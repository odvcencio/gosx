"use strict";
// Adaptive quality: the tier controller, the authored QualityLadder, promotion
// and demotion rules, and the LayerGroups visibility filter.
//
// Split out of the former client/js/runtime.test.js, which this set replaces
// and which no longer exists. Every shared fake, sandbox builder and fixture
// factory lives in ./runtime-test-harness.ts.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const vm = require("node:vm");

const {
  bootstrapSource,
  FakeElement,
  createContext,
  runScript,
  flushAsyncWork,
  loadSceneAdaptiveQualityAPI,
  createAdaptiveQualityHarness,
  createQualityLadderHarness,
  THREE_RUNG_LADDER,
  createQualityLadderRAFHarness,
  RAW_TO_GLOW_LADDER,
  readSceneMountSrc,
} = require("./runtime-test-harness.ts");

// Runs the mount's real post-FX status publisher in the VM that holds the governor.
function installRealPostFXPublisher(context) {
  const source = readSceneMountSrc();
  const start = source.indexOf("function applyScenePostFXState(");
  assert.notEqual(start, -1);
  // Use the real publisher rather than the controller harness's stub.
  vm.runInNewContext(source.slice(start, source.indexOf("\n  }", start) + 4), context);
}

for (const enabled of [false, true]) {
  test(`Scene3D ${enabled ? "adaptive" : "fixed"} balanced startup publishes the filtered post-FX state`, () => {
    const { api, context } = loadSceneAdaptiveQualityAPI();
    installRealPostFXPublisher(context);
    const state = api.createSceneAdaptiveQualityState({ adaptiveQuality: enabled, qualityTier: "balanced" }, {}, { tier: "full" });
    const mount = new FakeElement("div", null);
    mount.setAttribute("data-gosx-scene3d-postfx", "enabled");
    const effects = [{ kind: "ssao" }];
    const sceneState = { postEffects: effects, _adaptiveSourcePostEffects: effects };
    api.scenePrimeAdaptiveQuality(state, {}, mount, sceneState);
    assert.equal(sceneState.postEffects.length, 0, "balanced startup removes SSAO before rendering");
    assert.equal(mount.getAttribute("data-gosx-scene3d-postfx"), "none");
  });
}

// Suppression is the controller's last shed step, taken at the survival tier
// after sustained misses. It sheds every post effect except tone mapping and
// FXAA. A frame drawn with a post chain is linear light that only the
// tone-mapping pass maps to the display, so without that pass an HDR sky clips
// to white. The chain draws into a single-sample target, so FXAA keeps the
// edges that the canvas would otherwise antialias. With no tone mapping there
// is nothing to keep: FXAA alone would leave the frame in linear light.

// The chain is built inside the VM realm; Array.from returns a host array that
// deepEqual can compare with a literal.
const kinds = (chain) => Array.from(chain, (effect) => effect.kind);

function primeSuppressed(effects) {
  const { api, context } = loadSceneAdaptiveQualityAPI();
  installRealPostFXPublisher(context);
  const state = api.createSceneAdaptiveQualityState({ adaptiveQuality: true, qualityTier: "survival" }, {}, { tier: "full" });
  state.postFXSuppressed = true;
  const mount = new FakeElement("div", null);
  const sceneState = { postEffects: effects, _adaptiveSourcePostEffects: effects };
  api.scenePrimeAdaptiveQuality(state, {}, mount, sceneState);
  return { sceneState, mount };
}

test("Scene3D adaptive post-FX suppression keeps tone mapping and FXAA and sheds every other effect", () => {
  const tone = { kind: "toneMapping", mode: "aces" }, fxaa = { kind: "fxaa" };
  const effects = [{ kind: "ssao" }, { kind: "bloom" }, tone, fxaa];
  const { sceneState, mount } = primeSuppressed(effects);
  assert.deepEqual(kinds(sceneState.postEffects), ["toneMapping", "fxaa"], "suppression sheds every effect but tone mapping and FXAA");
  assert.equal(sceneState.postEffects[0], tone, "the authored tone mapping is kept as written, not copied");
  assert.equal(sceneState.postEffects[1], fxaa, "the authored FXAA is kept as written, not copied");
  assert.equal(mount.getAttribute("data-gosx-scene3d-postfx"), "enabled", "the tone-mapping pass still runs");
  assert.deepEqual(kinds(effects), ["ssao", "bloom", "toneMapping", "fxaa"], "the authored list that recovery restores from stays whole");
});

test("Scene3D adaptive post-FX suppression turns a denied TAA into FXAA beside the kept tone mapping", () => {
  const tone = { kind: "toneMapping" };
  const effects = [{ kind: "taa" }, { kind: "bloom" }, tone];
  const { sceneState } = primeSuppressed(effects);
  assert.deepEqual(kinds(sceneState.postEffects), ["toneMapping", "fxaa"], "TAA never enters history under suppression; FXAA covers its edges");
  assert.equal(sceneState.postEffects[0], tone);
  assert.deepEqual(kinds(effects), ["taa", "bloom", "toneMapping"], "the authored list stays whole");
  const both = primeSuppressed([{ kind: "taa" }, { kind: "fxaa" }, { kind: "toneMapping" }]).sceneState;
  assert.deepEqual(kinds(both.postEffects), ["fxaa", "toneMapping"], "an authored FXAA is not duplicated");
});

test("Scene3D adaptive post-FX suppression turns a denied SMAA into FXAA beside the kept tone mapping", () => {
  const tone = { kind: "toneMapping" };
  const effects = [{ kind: "bloom" }, tone, { kind: "smaa" }];
  const { sceneState } = primeSuppressed(effects);
  assert.deepEqual(kinds(sceneState.postEffects), ["toneMapping", "fxaa"], "SMAA is dropped; FXAA covers its edges");
  assert.equal(sceneState.postEffects[0], tone);
  assert.deepEqual(kinds(effects), ["bloom", "toneMapping", "smaa"], "the authored list stays whole");
  assert.deepEqual(kinds(primeSuppressed([{ kind: "toneMapping" }, { kind: "smaa" }, { kind: "taa" }]).sceneState.postEffects), ["toneMapping", "fxaa"], "SMAA and TAA together give one FXAA");
  assert.deepEqual(kinds(primeSuppressed([{ kind: "smaa" }, { kind: "fxaa" }, { kind: "toneMapping" }]).sceneState.postEffects), ["fxaa", "toneMapping"], "an authored FXAA is not duplicated");
  assert.deepEqual(kinds(primeSuppressed([{ kind: "bloom" }, { kind: "toneMapping" }]).sceneState.postEffects), ["toneMapping"], "a chain with no anti-aliasing gains none");
  assert.deepEqual(kinds(primeSuppressed([{ kind: "smaa" }, { kind: "bloom" }]).sceneState.postEffects), [], "without tone mapping the chain still empties");
});

test("Scene3D adaptive post-FX suppression sheds the whole chain when no tone mapping is authored", () => {
  for (const authored of [["ssao", "bloom", "fxaa"], ["fxaa"], ["taa", "fxaa"], ["bloom"]]) {
    const { sceneState, mount } = primeSuppressed(authored.map((kind) => ({ kind })));
    assert.equal(sceneState.postEffects.length, 0, `with no tone mapping to keep, suppression leaves no post chain for ${authored}`);
    assert.equal(mount.getAttribute("data-gosx-scene3d-postfx"), "none");
  }
});

function suppressionHarness(effects) {
  const h = createAdaptiveQualityHarness({ qualityTier: "survival" });
  installRealPostFXPublisher(h.context);
  const events = [];
  h.context.gosxSceneEmit = (level, name, detail) => events.push({ level, name, detail });
  h.sceneState._adaptiveSourcePostEffects = effects;
  h.sceneState.postEffects = effects;
  h.api.scenePrimeAdaptiveQuality(h.state, {}, h.mount, h.sceneState);
  return { ...h, events };
}

test("Scene3D adaptive controller keeps tone mapping and FXAA while it suppresses postFX and restores the chain on recovery", () => {
  const bloom = { kind: "bloom" }, tone = { kind: "toneMapping", mode: "aces" }, fxaa = { kind: "fxaa" };
  const h = suppressionHarness([{ kind: "ssao" }, bloom, tone, fxaa]);
  assert.deepEqual(Array.from(h.sceneState.postEffects), [bloom, tone, fxaa], "the survival tier alone drops only SSAO");

  for (let i = 0; i < 19; i++) h.sample(20);
  assert.equal(h.state.postFXSuppressed, false, "nineteen missed frames are not yet sustained");
  h.sample(20);
  assert.equal(h.state.postFXSuppressed, true);
  assert.equal(h.state.transitionReason, "postfx");
  assert.deepEqual(Array.from(h.sceneState.postEffects), [tone, fxaa], "suppression keeps tone mapping and FXAA and sheds bloom");
  assert.equal(h.mount.getAttribute("data-gosx-scene3d-postfx"), "enabled");
  assert.deepEqual(h.events.map((e) => e.name), ["adaptive-quality-transition"]);
  assert.equal(h.events[0].detail.reason, "postfx");

  for (let i = 0; i < 300; i++) h.sample(5, 4); // 300 good frames inside the 1500 ms sustained cooldown
  assert.equal(h.state.postFXSuppressed, true, "the cooldown holds the shed chain");
  assert.deepEqual(Array.from(h.sceneState.postEffects), [tone, fxaa]);
  h.sample(5, 1501); // advance past cooldownMS (1500)
  assert.equal(h.state.postFXSuppressed, false);
  assert.equal(h.state.transitionReason, "postfx-restore");
  assert.deepEqual(Array.from(h.sceneState.postEffects), [bloom, tone, fxaa], "recovery restores the survival-tier chain");
  assert.equal(h.mount.getAttribute("data-gosx-scene3d-postfx"), "enabled");
});

test("Scene3D adaptive controller does not suppress a chain with nothing left to shed", () => {
  const cases = {
    "tone mapping alone": [{ kind: "toneMapping" }],
    "tone mapping and FXAA": [{ kind: "toneMapping" }, { kind: "fxaa" }],
    "tone mapping after effects the survival tier already shed": [{ kind: "ssao" }, { kind: "contactShadows" }, { kind: "toneMapping" }],
    "tone mapping and a denied TAA": [{ kind: "taa" }, { kind: "toneMapping" }],
  };
  for (const [name, effects] of Object.entries(cases)) {
    const h = suppressionHarness(effects);
    const chain = kinds(h.sceneState.postEffects);
    const revision = h.state.qualityRevision;
    for (let i = 0; i < 80; i++) h.sample(20);
    assert.equal(h.state.badFrames >= 20, true, `${name}: the frames keep missing the budget`);
    assert.equal(h.state.postFXSuppressed, false, `${name}: suppression would shed nothing`);
    assert.equal(h.state.qualityRevision, revision, `${name}: no quality revision is spent`);
    assert.equal(h.state.cooldownUntilMS, 0, `${name}: no cooldown starts`);
    assert.notEqual(h.state.transitionReason, "postfx", `${name}: no postfx transition`);
    assert.deepEqual(h.events, [], `${name}: no adaptive-quality-transition event`);
    assert.deepEqual(kinds(h.sceneState.postEffects), chain, `${name}: the chain is unchanged`);
    assert.equal(h.mount.getAttribute("data-gosx-scene3d-quality-postfx-suppressed"), "false");
  }
});

test("Scene3D adaptive controller still suppresses a chain that has no tone mapping to keep", () => {
  const h = suppressionHarness([{ kind: "bloom" }, { kind: "fxaa" }]);
  for (let i = 0; i < 20; i++) h.sample(20);
  assert.equal(h.state.postFXSuppressed, true, "bloom and FXAA are running, so suppression sheds them");
  assert.equal(h.sceneState.postEffects.length, 0);
  assert.equal(h.mount.getAttribute("data-gosx-scene3d-postfx"), "none");
});

// FXAA is not free. On a canvas that was antialiased without post effects the
// WebGL2 renderer draws an FXAA pass after the suppressed chain (through the
// private fallback, or over the canvas's own MSAA). That pass reads nine texels
// per pixel where a vignette or a color grade reads one, and it measured about
// twice either on an integrated GPU. The controller asks the renderer whether
// it adds the pass and suppresses only when the effects it sheds cost more than
// the pass it adds. A renderer without the method (WebGPU, which resolves its
// MSAA into the post target) or one that answers no (a canvas that never had
// antialiasing) adds nothing, so shedding an effect is always a pass saved.
const rendererAdds = () => true;
const rendererAddsNothing = () => false;

function overBudget(effects, suppressedPostFXAddsFXAA, drawn) {
  const h = suppressionHarness(effects);
  if (suppressedPostFXAddsFXAA) h.renderer.suppressedPostFXAddsFXAA = suppressedPostFXAddsFXAA;
  if (drawn !== undefined) h.renderer.drawnPostEffects = () => drawn;
  const chain = kinds(h.sceneState.postEffects);
  const revision = h.state.qualityRevision;
  for (let i = 0; i < 80; i++) h.sample(20);
  return { ...h, chain, revision };
}

test("Scene3D adaptive controller does not trade single-pass color effects for the FXAA pass the renderer adds", () => {
  const cases = {
    "vignette and tone mapping": [{ kind: "vignette" }, { kind: "toneMapping" }],
    "color grade and tone mapping": [{ kind: "colorGrade" }, { kind: "toneMapping" }],
    "film grain and tone mapping": [{ kind: "grain" }, { kind: "toneMapping" }],
    "vignette, color grade and tone mapping": [{ kind: "vignette" }, { kind: "colorGrade" }, { kind: "toneMapping" }],
    "a vignette with no tone mapping, where the fallback would draw FXAA alone": [{ kind: "vignette" }],
    "FXAA alone, which the fallback would redraw": [{ kind: "fxaa" }],
  };
  for (const [name, effects] of Object.entries(cases)) {
    const run = overBudget(effects, rendererAdds);
    assert.equal(run.state.badFrames >= 20, true, `${name}: the frames keep missing the budget`);
    assert.equal(run.state.postFXSuppressed, false, `${name}: suppression would swap them for a pass that costs as much or more`);
    assert.equal(run.state.qualityRevision, run.revision, `${name}: no quality revision is spent`);
    assert.equal(run.state.cooldownUntilMS, 0, `${name}: no cooldown starts`);
    assert.notEqual(run.state.transitionReason, "postfx", `${name}: no postfx transition`);
    assert.deepEqual(run.events, [], `${name}: no adaptive-quality-transition event`);
    assert.deepEqual(kinds(run.sceneState.postEffects), run.chain, `${name}: the chain is unchanged`);
  }
});

test("Scene3D adaptive controller still sheds single-pass color effects when the renderer adds no FXAA", () => {
  const cases = {
    "vignette and tone mapping": [[{ kind: "vignette" }, { kind: "toneMapping" }], ["toneMapping"]],
    "color grade and tone mapping": [[{ kind: "colorGrade" }, { kind: "toneMapping" }], ["toneMapping"]],
    "film grain and tone mapping": [[{ kind: "grain" }, { kind: "toneMapping" }], ["toneMapping"]],
    "a vignette with no tone mapping": [[{ kind: "vignette" }], []],
    "FXAA alone, which an unantialiased canvas draws without it": [[{ kind: "fxaa" }], []],
  };
  for (const [name, [effects, left]] of Object.entries(cases)) {
    for (const renderer of [undefined, rendererAddsNothing]) {
      const run = overBudget(effects, renderer);
      assert.equal(run.state.postFXSuppressed, true, `${name}: suppression takes a pass off the frame and adds none`);
      assert.deepEqual(kinds(run.sceneState.postEffects), left, name);
    }
  }
});

test("Scene3D adaptive controller still suppresses when the shed effect costs more than the FXAA pass the renderer adds", () => {
  const cases = {
    "bloom and tone mapping": [[{ kind: "bloom" }, { kind: "toneMapping" }], ["toneMapping"]],
    "bloom, vignette and tone mapping": [[{ kind: "bloom" }, { kind: "vignette" }, { kind: "toneMapping" }], ["toneMapping"]],
    "depth of field and tone mapping": [[{ kind: "dof" }, { kind: "toneMapping" }], ["toneMapping"]],
    "bloom with no tone mapping": [[{ kind: "bloom" }], []],
  };
  for (const [name, [effects, left]] of Object.entries(cases)) {
    const run = overBudget(effects, rendererAdds);
    assert.equal(run.state.postFXSuppressed, true, name);
    assert.equal(run.state.transitionReason, "postfx", name);
    assert.equal(run.state.qualityRevision, run.revision + 1, `${name}: one revision`);
    assert.deepEqual(kinds(run.sceneState.postEffects), left, name);
  }
});

test("Scene3D adaptive controller does not count an FXAA pass the chain already runs", () => {
  const cases = {
    "an authored FXAA": [{ kind: "vignette" }, { kind: "toneMapping" }, { kind: "fxaa" }],
    "a denied TAA that the survival tier turned into FXAA": [{ kind: "taa" }, { kind: "vignette" }, { kind: "toneMapping" }],
  };
  for (const [name, effects] of Object.entries(cases)) {
    const run = overBudget(effects, rendererAdds);
    assert.equal(run.state.postFXSuppressed, true, `${name}: the renderer appends nothing, so the vignette is a pass saved`);
    assert.deepEqual(kinds(run.sceneState.postEffects), ["toneMapping", "fxaa"], name);
  }
  // With no tone mapping the chain empties and a fallback canvas redraws the FXAA the author had, so only the other effects are shed.
  const bloom = overBudget([{ kind: "bloom" }, { kind: "fxaa" }], rendererAdds);
  assert.equal(bloom.state.postFXSuppressed, true, "bloom is shed even though the fallback keeps an FXAA pass");
  const vignette = overBudget([{ kind: "vignette" }, { kind: "fxaa" }], rendererAdds);
  assert.equal(vignette.state.postFXSuppressed, true, "the vignette is shed and FXAA runs either way");
  assert.equal(vignette.sceneState.postEffects.length, 0);
});

test("Scene3D adaptive controller tells the renderer whether the chain it keeps is empty", () => {
  const asked = [];
  const ask = (kept) => { asked.push(kept); return false; };
  const run = (effects) => {
    asked.length = 0;
    const h = suppressionHarness(effects);
    h.renderer.suppressedPostFXAddsFXAA = ask;
    for (let i = 0; i < 80; i++) h.sample(20);
    return asked.slice();
  };
  assert.deepEqual(run([{ kind: "bloom" }, { kind: "toneMapping" }]), [true], "tone mapping is kept, so the chain is not empty");
  assert.deepEqual(run([{ kind: "bloom" }]), [false], "with no tone mapping the kept chain is empty");
  assert.deepEqual(run([{ kind: "bloom" }, { kind: "toneMapping" }, { kind: "fxaa" }]), [], "the kept chain has its own FXAA, so there is nothing to ask");
});

// The renderer drops effects that the mount's chain still holds: god rays and
// film grain at the survival tier, god rays with no physical sky, a specular
// bloom the draw path cannot run. Weighing the mount's chain counts passes that
// are never drawn, so the controller would spend its last step to trade the
// author's vignette for an FXAA pass. The renderer reports the chain it drew
// (drawnPostEffects), and the controller weighs that. Its fused "atmosphere"
// effect carries the god rays, grain and AgX tone mapping the author asked for,
// and the haze that the environment adds.
const atmosphere = (fields) => ({ kind: "atmosphere", haze: null, rays: null, ...fields });
const HAZE = { density: 0.002, heightFalloff: 0.04, sunScatter: 0.25 };
const RAYS = { intensity: 0.18, decay: 0.96, density: 0.9, samples: 12 };

function assertHolds(run, name) {
  assert.equal(run.state.badFrames >= 20, true, `${name}: the frames keep missing the budget`);
  assert.equal(run.state.postFXSuppressed, false, `${name}: suppression would swap drawn passes for a pass that costs as much or more`);
  assert.equal(run.state.qualityRevision, run.revision, `${name}: no quality revision is spent`);
  assert.equal(run.state.cooldownUntilMS, 0, `${name}: no cooldown starts`);
  assert.deepEqual(run.events, [], `${name}: no adaptive-quality-transition event`);
  assert.deepEqual(kinds(run.sceneState.postEffects), run.chain, `${name}: the chain is unchanged`);
}

test("Scene3D adaptive controller weighs the chain the renderer drew, not the mount's", () => {
  const vignette = { kind: "vignette" }, grade = { kind: "colorGrade" }, tone = { kind: "toneMapping" };
  const cases = {
    "god rays the survival tier turned off": [[{ kind: "godRays" }, vignette, tone], [vignette, tone]],
    "god rays beside tone mapping alone": [[{ kind: "godRays" }, tone], [tone]],
    "film grain the survival tier turned off, which leaves a tie": [[{ kind: "grain" }, vignette, grade, tone], [vignette, grade, tone]],
    "a specular bloom the draw path cannot run": [[{ kind: "bloom", source: "specular" }, tone], [tone]],
    "every effect dropped": [[{ kind: "godRays" }, { kind: "grain" }], []],
  };
  for (const [name, [effects, drawn]] of Object.entries(cases)) {
    assertHolds(overBudget(effects, rendererAdds, drawn), name);
  }
  const rays = overBudget([{ kind: "godRays" }, vignette, tone], rendererAdds, [atmosphere({ rays: RAYS }), vignette, tone]);
  assert.equal(rays.state.postFXSuppressed, true, "the renderer drew the god rays, so shedding them is a pass saved");
  assert.deepEqual(kinds(rays.sceneState.postEffects), ["toneMapping"]);
  const grain = overBudget([{ kind: "grain" }, vignette, grade, tone], rendererAdds, [atmosphere({ grain: 0.02 }), vignette, grade, tone]);
  assert.equal(grain.state.postFXSuppressed, true, "the renderer drew the grain, so the four passes become tone mapping and FXAA");
});

test("Scene3D adaptive controller weighs only what the author asked for in a fused atmosphere effect", () => {
  const vignette = { kind: "vignette" }, tone = { kind: "toneMapping" };
  const cases = {
    // Haze comes from the environment and stays under suppression, so it weighs nothing here or after.
    "haze": [atmosphere({ haze: HAZE }), false],
    "grain, which ties with the FXAA pass that replaces three passes": [atmosphere({ grain: 0.02 }), false],
    "grain of zero strength": [atmosphere({ grain: 0 }), false],
    "god rays": [atmosphere({ rays: RAYS }), true],
    "god rays with haze": [atmosphere({ haze: HAZE, rays: RAYS }), true],
  };
  for (const [name, [fused, sheds]] of Object.entries(cases)) {
    // The mount holds god rays, a vignette and tone mapping. The renderer drew the atmosphere effect, the vignette and tone mapping.
    const run = overBudget([{ kind: "godRays" }, vignette, tone], rendererAdds, [fused, vignette, tone]);
    if (sheds) assert.equal(run.state.postFXSuppressed, true, name);
    else assertHolds(run, name);
  }
  // The AgX effect replaces the tone-mapping effect (weight one) and the chain still ends in tone mapping.
  const agx = { kind: "toneMapping", mode: "agx" };
  assertHolds(overBudget([vignette, agx], rendererAdds, [vignette, atmosphere({ agx: true })]), "AgX tone mapping and a vignette");
  // Bloom and AgX weigh four, against three for the kept tone mapping and FXAA, so the bloom goes.
  const bloom = overBudget([{ kind: "bloom" }, agx], rendererAdds, [{ kind: "bloom" }, atmosphere({ agx: true })]);
  assert.equal(bloom.state.postFXSuppressed, true, "the AgX effect weighs what tone mapping weighs");
  assert.deepEqual(kinds(bloom.sceneState.postEffects), ["toneMapping"]);
});

test("Scene3D adaptive controller falls back to the mount's chain when the renderer reports none", () => {
  const bloom = [{ kind: "bloom" }, { kind: "toneMapping" }];
  for (const drawn of [null, undefined, "not a chain"]) {
    const run = overBudget(bloom, rendererAdds, drawn);
    assert.equal(run.state.postFXSuppressed, true, `a drawn chain of ${String(drawn)} is ignored`);
  }
  // A frame that drew nothing sheds nothing, even if the mount's chain holds effects.
  assertHolds(overBudget(bloom, rendererAdds, []), "an empty drawn chain");
});

test("Scene3D adaptive quality counts every costly post effect", () => {
  const tone = { kind: "toneMapping" };
  for (const kind of ["gtao", "ssr", "wboit", "sharpen", "volumetricFog"]) {
    // Alone beside tone mapping, so that only this kind's own weight can shed it.
    assert.deepEqual(kinds(overBudget([{ kind }, tone], undefined, undefined).sceneState.postEffects), ["toneMapping"], `${kind} sheds under suppression`);
    const effects = [{ kind }, { kind: "vignette" }, tone];
    const { api, context } = loadSceneAdaptiveQualityAPI();
    installRealPostFXPublisher(context);
    const state = api.createSceneAdaptiveQualityState({ adaptiveQuality: true, qualityTier: "balanced" }, {}, { tier: "full" });
    const sceneState = { postEffects: effects, _adaptiveSourcePostEffects: effects };
    api.scenePrimeAdaptiveQuality(state, {}, new FakeElement("div", null), sceneState);
    assert.deepEqual(kinds(sceneState.postEffects), ["vignette", "toneMapping"], `${kind} is left out on a balanced tier`);
  }
});

// Glare is no entry of the chain: the renderers add it from the environment.
test("Scene3D adaptive quality sheds lens glare", () => {
  const cases = [
    { optics: { enabled: true, glare: true }, want: true },
    { optics: { enabled: true }, want: false },
    { optics: { enabled: false, glare: true }, want: false },
  ];
  for (const { optics, want } of cases) {
    const h = suppressionHarness([{ kind: "toneMapping" }]);
    h.sceneState.environment = { optics };
    for (let i = 0; i < 80; i++) h.sample(20);
    assert.equal(h.state.postFXSuppressed, want, JSON.stringify(optics));
  }
});

test("Scene3D adaptive controller weighs a kind no renderer draws as nothing", () => {
  const tone = { kind: "toneMapping" };
  // A renderer without the method (WebGPU) leaves the mount's chain, where the unknown kind never draws.
  assertHolds(overBudget([{ kind: "paint" }, tone]), "an unknown kind beside tone mapping");
  assertHolds(overBudget([{ kind: "paint" }, { kind: "vignette" }, tone], rendererAdds), "an unknown kind beside a vignette, where FXAA would be added");
  const plain = overBudget([{ kind: "paint" }, { kind: "vignette" }, tone], rendererAddsNothing);
  assert.equal(plain.state.postFXSuppressed, true, "where nothing is added the vignette is a pass saved");
  const shed = overBudget([{ kind: "paint" }, { kind: "vignette" }, { kind: "bloom" }, tone]);
  assert.equal(shed.state.postFXSuppressed, true, "bloom still sheds beside the unknown kind");
  assert.deepEqual(kinds(shed.sceneState.postEffects), ["toneMapping"]);
});

// Bloom draws three passes at the square of its scale of the post resolution and a composite at full size. On an
// integrated GPU at 1280 by 720 the swap from bloom and tone mapping to tone mapping and FXAA measured 1 to 3 percent
// cheaper at the default scale of 0.5, and between 0.4 percent cheaper and 2 percent dearer at 0.35 (1 to 4 percent
// dearer at 0.25).
test("Scene3D adaptive controller keeps a bloom drawn below the default scale when FXAA would replace it", () => {
  const tone = { kind: "toneMapping" };
  for (const scale of [0.35, 0.25, 0.1, 0.499]) {
    const bloom = { kind: "bloom", scale };
    assertHolds(overBudget([bloom, tone], rendererAdds), `bloom at scale ${scale}: it weighs what the FXAA pass weighs`);
    const plain = overBudget([bloom, tone], rendererAddsNothing);
    assert.equal(plain.state.postFXSuppressed, true, `bloom at scale ${scale}: where no FXAA is added the bloom is a pass saved`);
    assert.deepEqual(kinds(plain.sceneState.postEffects), ["toneMapping"]);
    const authored = overBudget([bloom, tone, { kind: "fxaa" }], rendererAdds);
    assert.equal(authored.state.postFXSuppressed, true, `bloom at scale ${scale}: beside an authored FXAA it is shed, and nothing is added`);
  }
  const heavy = {
    "no scale": { kind: "bloom" },
    "a scale of zero, which the renderer reads as the default": { kind: "bloom", scale: 0 },
    "the default scale": { kind: "bloom", scale: 0.5 },
    "a larger scale": { kind: "bloom", scale: 0.8 },
    "a scale above one, which the renderer reads as the default": { kind: "bloom", scale: 1.5 },
    "mip bloom, which ignores the scale": { kind: "bloom", scale: 0.35, mode: "mip" },
  };
  for (const [name, bloom] of Object.entries(heavy)) {
    const run = overBudget([bloom, tone], rendererAdds);
    assert.equal(run.state.postFXSuppressed, true, `${name}: bloom costs more than the FXAA pass`);
    assert.deepEqual(kinds(run.sceneState.postEffects), ["toneMapping"], name);
  }
});

test("Scene3D adaptive controller asks about a chain that is not empty while a haze pass stays", () => {
  // Haze comes from the environment, so suppression keeps its atmosphere pass even when it empties the author's chain.
  // A canvas with its own MSAA appends FXAA to a chain that is not empty, but draws an empty one straight to the canvas.
  const vignette = { kind: "vignette" };
  const asked = [];
  const ownMSAA = (kept) => { asked.push(kept); return kept; };
  const hazy = overBudget([vignette], ownMSAA, [atmosphere({ haze: HAZE }), vignette]);
  assert.ok(asked.length > 0 && asked.every((kept) => kept === true), "the haze pass stays, so the kept chain is not empty");
  assertHolds(hazy, "a vignette beside haze: FXAA would follow the haze pass and cost more");
  asked.length = 0;
  const clear = overBudget([vignette], ownMSAA, [vignette]);
  assert.ok(asked.length > 0 && asked.every((kept) => kept === false), "with no haze the kept chain is empty");
  assert.equal(clear.state.postFXSuppressed, true, "an empty chain draws straight to the canvas, so the vignette is a pass saved");
  // Rays and grain go under suppression; only haze counts as a pass that stays.
  asked.length = 0;
  overBudget([vignette], ownMSAA, [atmosphere({ rays: RAYS, grain: 0.02 }), vignette]);
  assert.ok(asked.length > 0 && asked.every((kept) => kept === false), "an atmosphere effect without haze leaves nothing behind");
});

// The renderer adds tone mapping to a chain without one. Without haze it goes with
// the chain, which is work saved; with haze it stays.
test("Scene3D post-FX shed gate counts the tone mapping the renderer adds", () => {
  const { api } = loadSceneAdaptiveQualityAPI();
  const added = { kind: "toneMapping", implicit: true }, haze = { kind: "atmosphere", haze: {} };
  const sheds = (source: any[], ...drawn: any[]) => api.sceneAdaptivePostFXSheds({ _adaptiveSourcePostEffects: source, postEffects: source }, { suppressedPostFXAddsFXAA: () => true, drawnPostEffects: () => drawn });
  const vignette = { kind: "vignette" }, grade = { kind: "colorGrade" };
  assert.equal(sheds([vignette], vignette, added), false, "two small passes cost what the FXAA pass costs");
  assert.equal(sheds([vignette, grade], vignette, grade, added), true, "three cost more");
  assert.equal(sheds([vignette, grade], haze, vignette, grade, added), false, "with haze the added tone mapping stays, so only two passes go");
});

// The gate runs on every frame that misses the budget at the last tier, so it
// must not build the kept chain or normalize strings. A context whose array and
// string builders throw proves that it does neither.
test("Scene3D post-FX shed gate builds no array and normalizes no string", () => {
  const { api, context } = loadSceneAdaptiveQualityAPI();
  const effects = (...names) => names.map((kind) => ({ kind }));
  const sceneState = { _adaptiveSourcePostEffects: effects("taa", "bloom", "vignette", "toneMapping"), postEffects: effects("bloom", "vignette", "toneMapping", "fxaa") };
  const drawn = [{ kind: "atmosphere", haze: null, rays: { samples: 12 } }, { kind: "vignette" }, { kind: "toneMapping" }, { kind: "sharpen" }];
  const renderer = { suppressedPostFXAddsFXAA: () => true, drawnPostEffects: () => drawn };
  const expected = api.sceneAdaptivePostFXSheds(sceneState, renderer);
  vm.runInContext(`
    for (const name of ["push", "concat", "slice", "filter", "map"]) Array.prototype[name] = function() { throw new Error("gate called Array.prototype." + name); };
    for (const name of ["toLowerCase", "trim", "concat"]) String.prototype[name] = function() { throw new Error("gate called String.prototype." + name); };
  `, context);
  for (let i = 0; i < 100; i++) assert.equal(api.sceneAdaptivePostFXSheds(sceneState, renderer), expected);
  const idle = { suppressedPostFXAddsFXAA: () => true, drawnPostEffects: () => [] };
  assert.equal(api.sceneAdaptivePostFXSheds({ _adaptiveSourcePostEffects: [], postEffects: [] }, idle), false);
});

// Over every short chain, the gate must agree with what the frame draws. The
// kept chain comes from the real sceneAdaptivePostFXKept. Each renderer adds its
// FXAA the way the WebGL2 renderer does: a canvas on the private fallback adds
// one to any chain (alone, if the chain is empty); a canvas with its own MSAA
// adds one after a chain that is not empty; any other canvas adds none. Costs
// follow the contract in sceneAdaptivePostFXCost: tone mapping, vignette, color
// grade and grain weigh 1, FXAA and a bloom below the default scale 2, a kind no
// renderer draws 0 and every other effect 3. A renderer that reports its chain has dropped the god rays and the
// grain the survival tier turns off; the others leave the mount's chain. The
// gate must shed exactly when the drawn frame weighs less than the running one.
test("Scene3D post-FX shed gate sheds exactly when the frame it draws weighs less", () => {
  const { api } = loadSceneAdaptiveQualityAPI();
  const names = ["toneMapping", "fxaa", "taa", "bloom", "smallBloom", "vignette", "colorGrade", "grain", "ssao", "godRays", "sharpen"];
  let chains = [[]];
  for (let length = 1; length <= 4; length++) {
    chains = chains.concat(chains.filter((chain) => chain.length === length - 1).flatMap((prefix) => names.map((name) => [...prefix, name])));
  }
  assert.equal(chains.length, 1 + 11 + 121 + 1331 + 14641);
  const weight = { toneMapping: 1, vignette: 1, colorGrade: 1, grain: 1, fxaa: 2, smallBloom: 2, sharpen: 1 };
  const cost = (chain) => chain.reduce((sum, kind) => sum + (kind in weight ? weight[kind] : 3), 0);
  const effects = (chain) => chain.map((name) => (name === "smallBloom" ? { kind: "bloom", scale: 0.35 } : { kind: name }));
  // What the survival tier leaves running: no SSAO, sharpening or TAA, and an FXAA for a denied TAA.
  const survival = (chain) => {
    const next = chain.filter((kind) => kind !== "ssao" && kind !== "sharpen" && kind !== "taa");
    return chain.includes("taa") && !next.includes("fxaa") ? [...next, "fxaa"] : next;
  };
  const renderers = {
    fallback: { adds: () => true },
    msaa: { adds: (kept) => kept },
    plain: { adds: () => false },
    "no method": {},
    "reports its chain": { adds: () => true, drops: ["godRays", "grain"] },
    "reports its chain, own MSAA": { adds: (kept) => kept, drops: ["godRays", "grain"] },
  };
  // What the renderer draws for a kept chain: an FXAA after it, unless it has one.
  const drawnAfter = (kept, adds) => (adds && adds(kept.length > 0) && !kept.includes("fxaa") ? [...kept, "fxaa"] : kept);
  let sheds = 0, holds = 0, differs = 0;
  for (const source of chains) {
    const kept = Array.from(api.sceneAdaptivePostFXKept(effects(source)), (effect) => effect.kind);
    const running = survival(source);
    for (const [name, { adds, drops }] of Object.entries(renderers)) {
      const shown = drops ? running.filter((kind) => !drops.includes(kind)) : running;
      const sceneState = { _adaptiveSourcePostEffects: effects(source), postEffects: effects(running) };
      const renderer = adds ? { suppressedPostFXAddsFXAA: adds, ...(drops && { drawnPostEffects: () => effects(shown) }) } : null;
      const gate = api.sceneAdaptivePostFXSheds(sceneState, renderer);
      const after = drawnAfter(kept, adds);
      assert.equal(gate, cost(after) < cost(shown), `${name}: ${source} runs ${shown} and would draw ${after}`);
      if (gate) sheds += 1; else holds += 1;
      if (gate !== cost(after) < cost(running)) differs += 1;
    }
  }
  assert.ok(sheds > 1000 && holds > 1000, `the sweep reaches both outcomes (${sheds} sheds, ${holds} holds)`);
  assert.ok(differs > 100, `the renderer's chain changes the decision for ${differs} cases, which the mount's chain would get wrong`);
});

test("Scene3D declarative status bindings expose backend fallback and quality without CSS :has()", () => {
  const { api } = loadSceneAdaptiveQualityAPI();
  const scope = new FakeElement("section", null);
  const mount = new FakeElement("div", null);
  const renderer = new FakeElement("output", null);
  const fallback = new FakeElement("output", null);
  const quality = new FakeElement("output", null);
  scope.setAttribute("data-gosx-scene3d-status-scope", "");
  renderer.setAttribute("data-gosx-scene3d-status", "renderer");
  fallback.setAttribute("data-gosx-scene3d-status", "fallback");
  quality.setAttribute("data-gosx-scene3d-status", "quality");
  scope.appendChild(mount);
  scope.appendChild(renderer);
  scope.appendChild(fallback);
  scope.appendChild(quality);

  mount.setAttribute("data-gosx-scene3d-renderer", "webgl");
  mount.setAttribute("data-gosx-scene3d-renderer-fallback", "webgpu-unavailable");
  mount.setAttribute("data-gosx-scene3d-quality-active", "balanced");
  api.sceneSyncStatusBindings(mount);

  assert.equal(renderer.textContent, "WebGL2");
  assert.equal(renderer.getAttribute("data-state"), "webgl");
  assert.equal(fallback.textContent, "· fallback: WebGPU Unavailable");
  assert.equal(fallback.hidden, false);
  assert.equal(quality.textContent, "Balanced");

  mount.setAttribute("data-gosx-scene3d-renderer-fallback", "");
  api.sceneSyncStatusBindings(mount);
  assert.equal(fallback.textContent, "");
  assert.equal(fallback.hidden, true);
});

test("Scene3D adapter status follows live render truth, stays text-only, and skips unchanged writes", () => {
  const { api } = loadSceneAdaptiveQualityAPI();
  const scope = new FakeElement("section", null);
  const mount = new FakeElement("div", null);
  const adapter = new FakeElement("output", null);
  scope.setAttribute("data-gosx-scene3d-status-scope", "");
  adapter.setAttribute("data-gosx-scene3d-status", "adapter");
  scope.appendChild(mount);
  scope.appendChild(adapter);
  let text = "Waiting for adapter details";
  let writes = 0;
  Object.defineProperty(adapter, "textContent", {
    get() { return text; },
    set(value) { text = value; writes++; },
  });
  Object.defineProperty(adapter, "innerHTML", {
    set() { assert.fail("adapter details must never enter an HTML sink"); },
  });
  api.sceneSyncStatusBindings(mount);
  assert.equal(writes, 0, "keep the authored fallback until the renderer publishes truth");

  mount.setAttribute("data-gosx-scene3d-renderer", "webgpu");
  const label = '<img src=x onerror="throw 1">';
  mount.__gosxScene3DRenderBackendTruth = { backend: "webgpu", adapter: label, adapterInfo: { vendor: "other" } };
  api.sceneSyncStatusBindings(mount);
  assert.equal(adapter.textContent, label, "preserve the renderer's canonical label as plain text");
  assert.equal(adapter.getAttribute("data-state"), "ready");
  api.sceneSyncStatusBindings(mount);
  api.sceneSyncStatusBindings(mount);
  assert.equal(writes, 1, "quality refreshes must not keep mutating an unchanged report");

  mount.setAttribute("data-gosx-scene3d-renderer", "webgl");
  mount.__gosxScene3DRenderBackendTruth = { backend: "webgl", adapterInfo: { vendor: "Google", device: "SwiftShader" } };
  api.sceneSyncStatusBindings(mount);
  assert.equal(adapter.textContent, "Google SwiftShader", "backend fallback keeps software adapter details visible");
  assert.equal(writes, 2);

  mount.__gosxScene3DRenderBackendTruth = { backend: "webgl" };
  api.sceneSyncStatusBindings(mount);
  assert.equal(adapter.textContent, "adapter details unavailable");
  assert.equal(adapter.getAttribute("data-state"), "unavailable");
});

test("Scene3D status changes invalidate a keeper ledger texture once per changed value", () => {
  const { api, context } = loadSceneAdaptiveQualityAPI();
  const invalidated = [];
  context.window = { __gosx_scene3d_html: { invalidate: (id) => invalidated.push(id) } };
  const scope = new FakeElement("section", null);
  const mount = new FakeElement("div", null);
  const surface = new FakeElement("div", null);
  const renderer = new FakeElement("output", null);
  scope.setAttribute("data-gosx-scene3d-status-scope", "");
  surface.setAttribute("data-gosx-scene-html", "keeper-ledger");
  renderer.setAttribute("data-gosx-scene3d-status", "renderer");
  scope.appendChild(mount);
  scope.appendChild(surface);
  surface.appendChild(renderer);

  mount.setAttribute("data-gosx-scene3d-renderer", "webgpu");
  api.sceneSyncStatusBindings(mount);
  api.sceneSyncStatusBindings(mount);
  assert.deepEqual(invalidated, ["keeper-ledger"]);

  mount.setAttribute("data-gosx-scene3d-renderer", "webgl");
  api.sceneSyncStatusBindings(mount);
  assert.equal(renderer.textContent, "WebGL2");
  assert.deepEqual(invalidated, ["keeper-ledger", "keeper-ledger"]);
});

test("Scene3D adaptive profiles start balanced and expose exact frame contract", () => {
  const { state, mount } = createAdaptiveQualityHarness();
  assert.equal(state.requestedTier, "balanced");
  assert.equal(state.activeTier, "balanced");
  assert.deepEqual(JSON.parse(JSON.stringify(state.activeProfile)), {
    tier: "balanced", detail: true, dprCap: 1.25, surfaceResolution: 128,
    causticsResolution: 384, objectShadowResolution: 384,
    objectTextureMaxSide: 384, objectTexturePixelBudget: 442368,
    expensivePassCadence: 2,
  });
  assert.equal(mount.getAttribute("data-gosx-scene3d-quality-requested"), "balanced");
  assert.equal(mount.getAttribute("data-gosx-scene3d-quality-active"), "balanced");
  assert.equal(mount.__gosxScene3DQualityState.profile, state.activeProfile);
  const mountSource = readSceneMountSrc();
  assert.match(mountSource, /qualityEnabled: qualityEnabled,[\s\S]{0,320}qualityProfile: qualityProfile,[\s\S]{0,320}performanceMeasurement: adaptiveQuality\.lastMeasurement/);
});

test("Scene3D adaptive config objects default enabled and disabled mode sends no profile override", () => {
  const { api } = loadSceneAdaptiveQualityAPI();
  const enabled = api.createSceneAdaptiveQualityState({ adaptiveQuality: { tier: "balanced" } }, {}, {});
  const disabled = api.createSceneAdaptiveQualityState({ adaptiveQuality: { enabled: false }, qualityTier: "balanced" }, {}, {});
  assert.equal(enabled.enabled, true);
  assert.equal(disabled.enabled, false);
  const mountSource = readSceneMountSrc();
  assert.match(mountSource, /const qualityProfile = qualityEnabled && adaptiveQuality\.activeProfile[\s\S]{0,100}: null/);
});

test("Scene3D adaptive measurement escapes stale renderer timing and respects authored frame caps", () => {
  const locked = createAdaptiveQualityHarness();
  locked.renderer.pollPerformanceSample = function() { return null; };
  locked.renderer.getPerformanceTimingStatus = function() { return { available: true, active: true, pending: true, source: "gpu-test" }; };
  const before = locked.state.validSamples;
  // Model actual CPU work: a 34 ms frame with almost no CPU work can be a
  // healthy 30 Hz display, so these frames spend 33 ms of it on the CPU.
  function stalledFrame() {
    locked.clock.now += 34;
    locked.api.sceneUpdateAdaptiveQuality(locked.state, locked.mount, locked.sceneState, {},
      locked.clock.now - 33, locked.clock.now, locked.renderer);
  }
  for (let i = 0; i < 7; i++) stalledFrame();
  assert.equal(locked.state.validSamples, before, "a healthy timestamp ring gets a bounded window to deliver a sample");
  for (let i = 0; i < 3; i++) stalledFrame();
  assert.ok(locked.state.validSamples > before, "a renderer timer that never resolves must fall back to display-frame timing");
  assert.equal(locked.state.measurement, "cpu-raf-stale-renderer-timing");
  assert.equal(locked.state.activeTier, "survival", "severely missed display frames must still downshift quality");
  assert.equal(locked.mount.getAttribute("data-gosx-scene3d-quality-renderer-timing-misses"), "10");

  const capped = createAdaptiveQualityHarness({ maxFPS: 30 });
  capped.renderer.pollPerformanceSample = function() { return null; };
  capped.renderer.getPerformanceTimingStatus = function() { return { available: false, active: false, pending: false, source: "none" }; };
  for (let i = 0; i < 24; i++) capped.sample(99, 34);
  assert.equal(capped.state.measurement, "cpu-raf");
  assert.equal(capped.state.activeTier, "balanced", "authored 30 FPS rAF cadence must not trigger a false downshift");

  // maxFrameRate is the key the Scene3D frame limiter honors FIRST (see
  // sceneAnimationFrameIntervalMS), and it is the key real apps author. The
  // budget derivation once read only maxFPS, so a maxFrameRate-capped scene
  // measured its own authored ~33ms cadence against the adaptive target and
  // demoted itself to the floor over and over — on the m31labs galaxy every
  // rung step re-partitioned the point layers and read as gas-body flicker.
  const capdRate = createAdaptiveQualityHarness({ maxFrameRate: 30, adaptiveTargetFrameMS: 28 });
  capdRate.renderer.pollPerformanceSample = function() { return null; };
  capdRate.renderer.getPerformanceTimingStatus = function() { return { available: false, active: false, pending: false, source: "none" }; };
  for (let i = 0; i < 60; i++) capdRate.sample(99, 34);
  assert.equal(capdRate.state.measurement, "cpu-raf");
  assert.equal(capdRate.state.activeTier, "balanced", "authored maxFrameRate cadence must not trigger a false downshift");
  assert.ok(capdRate.state.cpuRAFBudgetMS >= 1000 / 30 - 0.1, "cpu-raf budget must honor maxFrameRate, got " + capdRate.state.cpuRAFBudgetMS);
});

test("Scene3D tier and rung governors shed sustained CPU work even with fast GPU timestamps", () => {
  for (const h of [createAdaptiveQualityHarness({ qualityTier: "full" }),
    createQualityLadderHarness(THREE_RUNG_LADDER, { qualityStartRung: 2 })]) {
    const initial = h.state.mode === "ladder" ? h.state.rungIndex : h.state.activeTier;
    for (let i = 0; i < 24; i++) {
      h.clock.now += 34;
      h.renderer.sample = { source: "gpu-timestamp", durationMS: 2, atMS: h.clock.now };
      h.api.sceneUpdateAdaptiveQuality(h.state, h.mount, h.sceneState, {}, h.clock.now - 30, h.clock.now, h.renderer);
    }
    const current = h.state.mode === "ladder" ? h.state.rungIndex : h.state.activeTier;
    assert.notEqual(current, initial, "CPU frame work must drive a downshift");
    assert.equal(h.state.measurement, "cpu-work+gpu-timestamp");
    assert.equal(h.state.lastMeasurement.durationMS, 30);
    assert.equal(h.state.lastMeasurement.rendererDurationMS, 2, "preserve the actual GPU measurement");
    assert.equal(h.state.lastMeasurement.cpuDurationMS, 30);
    h.clock.now += 34;
    h.renderer.sample = { durationMS: 36, source: "gpu-timestamp" };
    h.api.sceneUpdateAdaptiveQuality(h.state, h.mount, h.sceneState, {}, h.clock.now - 3, h.clock.now, h.renderer);
    assert.equal(h.state.lastMeasurement.durationMS, 36, "GPU-bound work still governs");
    assert.equal(h.state.lastMeasurement.source, "gpu-timestamp");
  }
});

test("Scene3D keeps its quality while a still picture settles", () => {
  for (const make of [() => createAdaptiveQualityHarness({ qualityTier: "full" }),
    () => createQualityLadderHarness(THREE_RUNG_LADDER, { qualityStartRung: 2 })]) {
    for (const settling of [true, false]) {
      const h = make();
      const level = () => h.state.mode === "ladder" ? h.state.rungIndex : h.state.activeTier;
      const initial = level(), counted = h.state.frameCount;
      h.sceneState._settling = settling;
      for (let i = 0; i < 80; i++) {
        h.clock.now += 120;
        h.renderer.sample = { source: "gpu-timestamp", durationMS: 120, atMS: h.clock.now };
        h.api.sceneUpdateAdaptiveQuality(h.state, h.mount, h.sceneState, {}, h.clock.now - 3, h.clock.now, h.renderer);
      }
      assert.equal(level() === initial, settling, h.state.mode + (settling ? ": nothing moves, so slow frames cost nothing" : ": slow frames of a moving scene shed quality"));
      assert.equal(h.state.rendererSample.durationMS, 120, "the frame meter still gets the measurement");
      assert.equal(h.state.frameCount === counted, settling, "settling does not use up the warm-up");
    }
  }
});

test("Scene3D adaptiveBudget gpu keeps quality on CPU-bound frames and still sheds GPU-bound ones", () => {
  for (const h of [createAdaptiveQualityHarness({ qualityTier: "full", adaptiveBudget: "gpu" }),
    createQualityLadderHarness(THREE_RUNG_LADDER, { qualityStartRung: 2, adaptiveBudget: "gpu" })]) {
    const initial = h.state.mode === "ladder" ? h.state.rungIndex : h.state.activeTier;
    for (let i = 0; i < 40; i++) {
      h.clock.now += 34;
      h.renderer.sample = { source: "gpu-pass-timestamp", gpuMS: 7, atMS: h.clock.now };
      h.api.sceneUpdateAdaptiveQuality(h.state, h.mount, h.sceneState, {}, h.clock.now - 30, h.clock.now, h.renderer);
    }
    assert.equal(h.state.mode === "ladder" ? h.state.rungIndex : h.state.activeTier, initial, "30 ms of CPU work with 7 ms of GPU time keeps quality");
    assert.equal(h.state.measurement, "gpu-pass-timestamp");
    assert.equal(h.state.lastMeasurement.durationMS, 7);
    assert.equal(h.state.lastMeasurement.cpuDurationMS, 30, "the CPU time stays on the sample");
    for (let i = 0; i < 24; i++) {
      h.clock.now += 16;
      h.renderer.sample = { source: "gpu-pass-timestamp", gpuMS: 36, atMS: h.clock.now };
      h.api.sceneUpdateAdaptiveQuality(h.state, h.mount, h.sceneState, {}, h.clock.now - 3, h.clock.now, h.renderer);
    }
    assert.notEqual(h.state.mode === "ladder" ? h.state.rungIndex : h.state.activeTier, initial, "GPU-bound frames still shed quality");
  }
});

test("Scene3D adaptiveBudget gpu never falls back to display timing while a GPU timer is present", () => {
  for (const h of [createAdaptiveQualityHarness({ qualityTier: "full", adaptiveBudget: "gpu" }),
    createQualityLadderHarness(THREE_RUNG_LADDER, { qualityStartRung: 2, adaptiveBudget: "gpu" })]) {
    const initial = h.state.mode === "ladder" ? h.state.rungIndex : h.state.activeTier;
    h.renderer.pollPerformanceSample = function() { return null; };
    h.renderer.getPerformanceTimingStatus = function() { return { available: true, active: true, pending: true, source: "gpu-pass-timestamp" }; };
    for (let i = 0; i < 60; i++) {
      h.clock.now += 80;
      h.api.sceneUpdateAdaptiveQuality(h.state, h.mount, h.sceneState, {}, h.clock.now - 30, h.clock.now, h.renderer);
    }
    assert.equal(h.state.mode === "ladder" ? h.state.rungIndex : h.state.activeTier, initial, "slow display frames without GPU samples keep quality");
    assert.notEqual(h.state.measurement, "cpu-raf-stale-renderer-timing");
  }
});

test("Scene3D CPU work sampling honors an authored 30 FPS cadence", () => {
  const h = createAdaptiveQualityHarness({ maxFrameRate: 30 });
  for (let i = 0; i < 30; i++) {
    h.clock.now += 34;
    h.renderer.sample = { source: "gpu-timestamp", durationMS: 2 };
    h.api.sceneUpdateAdaptiveQuality(h.state, h.mount, h.sceneState, {}, h.clock.now - 25, h.clock.now, h.renderer);
  }
  assert.equal(h.state.activeTier, "balanced");
  assert.equal(h.state.measurement, "cpu-work+gpu-timestamp");
});

test("Scene3D adaptive controller is hysteretic, cooldown-safe, and recovers one tier", () => {
  const sustained = createAdaptiveQualityHarness();
  for (let i = 0; i < 19; i++) sustained.sample(20);
  assert.equal(sustained.state.activeTier, "balanced");
  sustained.sample(20);
  assert.equal(sustained.state.activeTier, "survival");
  assert.equal(sustained.state.qualityRevision, 1);
  assert.equal(sustained.state.postFXSuppressed, false, "postFX must remain until after survival");
  assert.equal(sustained.state.cooldownMS, 1500, "sustained cooldown is the 1500 ms default");
  assert.equal(sustained.state.severeCooldownMS, 750, "severe cooldown is the 750 ms default");
  for (let i = 0; i < 300; i++) sustained.sample(5, 4); // 300 good frames inside the 1500 ms sustained cooldown
  assert.equal(sustained.state.activeTier, "survival", "cooldown must prevent oscillation");
  sustained.sample(5, 1501); // advance past cooldownMS (1500)
  assert.equal(sustained.state.activeTier, "balanced", "recovery is one tier and never above requested balanced");

  const severe = createAdaptiveQualityHarness();
  severe.sample(40); severe.sample(40);
  assert.equal(severe.state.activeTier, "balanced");
  severe.sample(40);
  assert.equal(severe.state.activeTier, "survival", "three >2x samples must severe-downshift");
});

test("Scene3D both governors demote after the BadFrames and SevereFrames of the scene", () => {
  for (const [governor, frameMS, frames] of [[{ badFrames: 5 }, 20, 5], [{ severeFrames: 5 }, 40, 5], [{ severeFrames: 1 }, 40, 1]] as const) {
    const tier = createAdaptiveQualityHarness({ autoQualityGovernor: governor });
    const ladder = createQualityLadderHarness(THREE_RUNG_LADDER, { qualityStartRung: 2, autoQualityGovernor: governor });
    for (let i = 0; i < frames - 1; i++) { tier.sample(frameMS); ladder.sample(frameMS); }
    assert.deepEqual([tier.state.activeTier, ladder.state.rungIndex], ["balanced", 2], `early demotion for ${JSON.stringify(governor)}`);
    tier.sample(frameMS); ladder.sample(frameMS);
    assert.deepEqual([tier.state.activeTier, ladder.state.rungIndex], ["survival", 1], JSON.stringify(governor));
  }
});

test("Scene3D adaptive controller sheds postFX last and bounds DOM telemetry", () => {
  const harness = createAdaptiveQualityHarness({ qualityTier: "full" });
  let writes = 0;
  const originalSet = harness.mount.setAttribute.bind(harness.mount);
  harness.mount.setAttribute = function(name, value) { writes += 1; originalSet(name, value); };
  for (let i = 0; i < 20; i++) harness.sample(20);
  assert.equal(harness.state.activeTier, "balanced");
  assert.equal(harness.state.postFXSuppressed, false);
  harness.sample(20, 5001);
  for (let i = 1; i < 20; i++) harness.sample(20);
  assert.equal(harness.state.activeTier, "survival");
  assert.equal(harness.state.postFXSuppressed, false);
  harness.sample(20, 5001);
  for (let i = 1; i < 20; i++) harness.sample(20);
  assert.equal(harness.state.activeTier, "survival");
  assert.equal(harness.state.postFXSuppressed, true);
  assert.ok(writes < 180, "quality attrs must publish at <=4Hz or transitions, got " + writes);
  assert.equal(harness.mount.__gosxScene3DQualityState.validSamples, harness.state.validSamples);
  assert.equal(harness.mount.__gosxScene3DQualityState.measurement, "gpu-test");
});

test("Scene3D QualityLadder: no ladder authored leaves mode=tier (back-compat)", () => {
  const { api } = loadSceneAdaptiveQualityAPI();
  const noLadder = api.createSceneAdaptiveQualityState({ adaptiveQuality: true, qualityTier: "balanced" }, {}, {});
  assert.equal(noLadder.mode, "tier");
  assert.equal(noLadder.enabled, true, "no ladder authored must leave the dprCap-tier governor's enabled flag untouched");

  const emptyLadder = api.createSceneAdaptiveQualityState({ adaptiveQuality: true, scene: { qualityLadder: [] } }, {}, {});
  assert.equal(emptyLadder.mode, "tier", "an empty qualityLadder array must be treated as no ladder authored");
});

test("Scene3D QualityLadder: authoring a ladder switches mode and disables the dprCap-tier gate (never touches DPR)", () => {
  const { state } = createQualityLadderHarness(THREE_RUNG_LADDER);
  assert.equal(state.mode, "ladder");
  // sceneViewportFromMount's DPR clamp is gated on `adaptiveQuality.enabled`
  // — false here means a ladder-governed mount NEVER restricts DPR via the
  // adaptive-quality path, per the PRIME DIRECTIVE.
  assert.equal(state.enabled, false);
});

test("Scene3D QualityLadder: QualityStartRung is primed before the first render (postEffects admitted-set, not the full authored list)", () => {
  const { sceneState, mount, bloom, tonemap, customLens } = createQualityLadderHarness(THREE_RUNG_LADDER, {
    qualityStartRung: 1,
  });
  // Rung 1 ("glow") admits only "bloom".
  assert.deepEqual(sceneState.postEffects, [bloom]);
  assert.notEqual(sceneState.postEffects.indexOf(bloom), -1);
  assert.equal(sceneState.postEffects.indexOf(tonemap), -1);
  assert.equal(sceneState.postEffects.indexOf(customLens), -1);
  assert.equal(mount.getAttribute("data-gosx-scene3d-quality-rung"), "1");
  assert.equal(mount.getAttribute("data-gosx-scene3d-quality-rung-name"), "glow");
  assert.equal(mount.getAttribute("data-gosx-scene3d-quality-ladder"), "true");
});

test("Scene3D QualityLadder: PROMOTE after N consecutive headroom frames admits the next rung's effects, custom pass source survives verbatim", () => {
  const { state, sceneState, sample, bloom, tonemap, customLens } = createQualityLadderHarness(THREE_RUNG_LADDER, {
    qualityStartRung: 1,
  });
  assert.equal(state.rungIndex, 1);
  assert.equal(state.rungPromoteFrames, 120);
  // Headroom frames: target=16, promoteThreshold=0.7 -> need frameMS < 11.2.
  for (let i = 0; i < 119; i++) sample(5);
  assert.equal(state.rungIndex, 1, "must not promote before rungPromoteFrames consecutive headroom frames");
  sample(5);
  assert.equal(state.rungIndex, 2, "must promote exactly one rung after rungPromoteFrames");
  assert.equal(state.rungReason, "recovered");
  assert.equal(state.rungRevision, 1);
  // Rung 2 ("full") admits all three — the custom pass object is the SAME
  // reference as the author's original source array entry, proving the
  // rung-change filter never rebuilds/clones effect records (compiled
  // Selena pass source, e.g. vertexGLSL/fragmentGLSL, survives verbatim).
  assert.equal(sceneState.postEffects.length, 3);
  assert.notEqual(sceneState.postEffects.indexOf(bloom), -1);
  assert.notEqual(sceneState.postEffects.indexOf(tonemap), -1);
  const survived = sceneState.postEffects[sceneState.postEffects.indexOf(customLens)];
  assert.strictEqual(survived, customLens, "custom pass must be the exact same object reference, not a rebuilt clone");
  assert.equal(survived.vertexGLSL, customLens.vertexGLSL);
  assert.equal(survived.fragmentGLSL, customLens.fragmentGLSL);
});

test("Scene3D QualityLadder: promote is a no-op at the top rung (saturated ladder does not spam transitions)", () => {
  const { state, sample } = createQualityLadderHarness(THREE_RUNG_LADDER, {
    qualityStartRung: 2,
  });
  assert.equal(state.rungIndex, 2);
  for (let i = 0; i < 400; i++) sample(5);
  assert.equal(state.rungIndex, 2, "already at the top rung; must stay put");
  assert.equal(state.rungRevision, 0, "no-op promote attempts must not bump the revision");
});

test("Scene3D QualityLadder: DEMOTE on the dprCap-tier controller's sustained-miss condition (badFrames >= 20), floor rung is raw (postFX off)", () => {
  const { state, sceneState, sample } = createQualityLadderHarness(THREE_RUNG_LADDER, {
    qualityStartRung: 1,
  });
  for (let i = 0; i < 19; i++) sample(20);
  assert.equal(state.rungIndex, 1, "19 bad frames must not yet demote");
  sample(20);
  assert.equal(state.rungIndex, 0, "20th sustained-bad frame must demote exactly one rung");
  assert.equal(state.rungReason, "sustained");
  assert.equal(state.rungRevision, 1);
  assert.equal(sceneState.postToneMappingDenied, true, "a raw rung also holds back the pass made for Environment.ToneMapping");
  // .length check, not deepEqual against a literal [] — the empty-admission
  // branch constructs its array literal inside the vm-sandboxed harness
  // realm (a real cross-realm artifact of THIS test harness only; the
  // production bundle runs in a single realm), which trips
  // assert.deepStrictEqual's realm-sensitive comparison despite both sides
  // printing identically as [].
  assert.equal(sceneState.postEffects.length, 0, "rung 0 (raw) admits no postEffects — the crisp floor, never a blurred low-res composite");
});

test("Scene3D QualityLadder: three severe (>2x budget) frames force an immediate demote", () => {
  const { state, sample } = createQualityLadderHarness(THREE_RUNG_LADDER, {
    qualityStartRung: 2,
  });
  sample(40); sample(40);
  assert.equal(state.rungIndex, 2);
  sample(40);
  assert.equal(state.rungIndex, 1, "three >2x samples must severe-downshift one rung");
  assert.equal(state.rungReason, "severe");
});

test("Scene3D QualityLadder: holdQualityPromotion preserves fast-frame recovery without multi-rung promotion", () => {
  const { state, sample } = createQualityLadderHarness(THREE_RUNG_LADDER, {
    qualityStartRung: 0,
  });
  state.holdQualityPromotion = true;
  for (let i = 0; i < 121; i++) sample(8);
  assert.equal(state.rungIndex, 0, "held promotions stay at the floor despite more than 120 fast frames");

  state.holdQualityPromotion = false;
  sample(8);
  assert.equal(state.rungIndex, 1, "the next healthy sample promotes using the saved goodFrames");
  assert.equal(state.rungRevision, 1, "the saved recovery promotes exactly one rung");
});

test("Scene3D QualityLadder: holdQualityPromotion leaves severe and sustained demotions unchanged", () => {
  const severe = createQualityLadderHarness(THREE_RUNG_LADDER, {
    qualityStartRung: 2,
  });
  severe.state.holdQualityPromotion = true;
  severe.sample(40); severe.sample(40);
  assert.equal(severe.state.rungIndex, 2);
  severe.sample(40);
  assert.equal(severe.state.rungIndex, 1, "three >2x samples still severe-downshift one rung while promotion is held");
  assert.equal(severe.state.rungReason, "severe");
  assert.equal(severe.state.rungRevision, 1);

  const sustained = createQualityLadderHarness(THREE_RUNG_LADDER, {
    qualityStartRung: 1,
  });
  sustained.state.holdQualityPromotion = true;
  for (let i = 0; i < 19; i++) sustained.sample(20);
  assert.equal(sustained.state.rungIndex, 1, "the default sustained threshold is still 20 bad frames");
  sustained.sample(20);
  assert.equal(sustained.state.rungIndex, 0, "the 20th sustained-bad frame still demotes exactly one rung");
  assert.equal(sustained.state.rungReason, "sustained");
  assert.equal(sustained.state.rungRevision, 1);
});

test("Scene3D QualityLadder: demote is a no-op at rung 0 (raw floor already reached)", () => {
  const { state, sample } = createQualityLadderHarness(THREE_RUNG_LADDER, {
    qualityStartRung: 0,
  });
  for (let i = 0; i < 200; i++) sample(40);
  assert.equal(state.rungIndex, 0, "already at the raw floor; must stay put");
  assert.equal(state.rungRevision, 0, "no-op demote attempts must not bump the revision");
});

test("Scene3D QualityLadder: hysteresis/cooldown prevent oscillation and recovery promotes exactly one rung", () => {
  const { state, sample } = createQualityLadderHarness(THREE_RUNG_LADDER, {
    qualityStartRung: 2,
  });
  for (let i = 0; i < 20; i++) sample(20);
  assert.equal(state.rungIndex, 1, "sustained bad frames demote from the top rung");
  // Cooldown must suppress further transitions even under continued good
  // frames (the dprCap-tier controller's cooldownMS is reused verbatim).
  for (let i = 0; i < 300; i++) sample(5, 4); // 300 good frames inside the 1500 ms sustained cooldown
  assert.equal(state.rungIndex, 1, "cooldown must prevent an immediate re-promote");
  sample(5, 1501); // advance past cooldownMS (1500)
  assert.equal(state.rungIndex, 2, "recovery promotes exactly one rung once the cooldown elapses");
});

// --- Promotion rule must differ by measurement source (cpu-raf vs GPU timing) ---
//
// Bug: on a real browser without GPU timestamp-query support (regular Chrome
// stable — the common case), the measurement source is cpu-raf and the rAF
// interval on a vsync-locked display floors at ~1/refreshRate (~16.7ms @60Hz)
// even on a perfectly healthy page — it can never read below
// state.rungPromoteThreshold (0.7) × target, so the ladder could never
// promote past the boot rung in production (observed: postfx stayed "none"
// after 13k+ frames at a locked 60fps). The headless test harness always
// grants gpu timing, which is why this never surfaced in CI.
test("Scene3D QualityLadder: cpu-raf measurement promotes on sustained clean cadence (frameMS <= 1.06x target), not GPU headroom", () => {
  const { state, sample, mount } = createQualityLadderRAFHarness(THREE_RUNG_LADDER, {
    qualityStartRung: 0,
  });
  assert.equal(state.rungPromoteFrames, 120);
  // A perfectly healthy vsync-locked 60Hz page: frameMS ~16.7 against a
  // target of 16 never has "headroom" below 0.7x (11.2ms) — the OLD rule
  // would stay stuck here forever. The raf-cadence rule only requires not
  // exceeding target by more than 6% (<= 16.96ms), which 16.7 satisfies.
  for (let i = 0; i < 119; i++) sample(16.7);
  assert.equal(state.rungIndex, 0, "must not promote before rungPromoteFrames consecutive clean-cadence frames");
  assert.equal(state.measurement, "cpu-raf", "must be measuring via the cpu-raf fallback, not GPU timing");
  sample(16.7);
  assert.equal(state.rungIndex, 1, "must promote exactly one rung after rungPromoteFrames clean-cadence frames");
  assert.equal(state.rungReason, "recovered");
  assert.equal(state.rungPromoteRule, "raf-cadence", "the raf-cadence rule, not gpu-headroom, must have driven this promotion");
  assert.equal(mount.getAttribute("data-gosx-scene3d-quality-promote-rule"), "raf-cadence");
});

test("Scene3D QualityLadder: cpu-raf measurement does NOT promote when frames exceed the clean-cadence ceiling", () => {
  const { state, sample } = createQualityLadderRAFHarness(THREE_RUNG_LADDER, {
    qualityStartRung: 0,
  });
  // 25ms frames on a 16ms target exceed the 1.06x (16.96ms) clean-cadence
  // ceiling every frame — this must never accumulate goodFrames toward a
  // promotion (already at the floor rung, so any spurious demote attempt is
  // also a safe no-op — this asserts the ladder simply never climbs).
  for (let i = 0; i < 200; i++) sample(25);
  assert.equal(state.rungIndex, 0, "must not promote when cpu-raf frames consistently exceed the clean-cadence ceiling");
  assert.equal(state.measurement, "cpu-raf");
  assert.equal(state.rungPromoteRule, "raf-cadence");
});

test("Scene3D QualityLadder: active scroll input does not demote on cpu-raf cadence spikes", () => {
  const harness = createQualityLadderRAFHarness(THREE_RUNG_LADDER, {
    qualityStartRung: 1,
  });
  const { state, sceneState, sample, clock } = harness;
  sceneState._scrollCamera = {
    start: 10,
    end: 4,
    _activeInputUntil: clock.now + 5000,
  };
  for (let i = 0; i < 30; i++) sample(40);
  assert.equal(state.rungIndex, 1, "scroll-time cpu-raf spikes must not demote the ladder");
  assert.equal(state.badFrames, 0);
  assert.equal(state.severeFrames, 0);
  assert.equal(state.measurement, "cpu-raf-scroll-interaction");
  assert.equal(state.rungPromoteRule, "scroll-interaction-held");

  sceneState._scrollCamera._activeInputUntil = clock.now - 1000;
  for (let i = 0; i < 3; i++) sample(40);
  assert.equal(state.rungIndex, 1, "post-scroll cooldown must still hold the current rung");

  sceneState._scrollCamera._activeInputUntil = clock.now - 2000;
  for (let i = 0; i < 3; i++) sample(40);
  assert.equal(state.rungIndex, 0, "real post-scroll severe misses must still demote");
});

test("Scene3D QualityLadder: GPU-measured samples still use the original headroom rule (unchanged)", () => {
  const { state, sample, mount } = createQualityLadderHarness(THREE_RUNG_LADDER, {
    qualityStartRung: 0,
  });
  // 5ms GPU-measured frames against a 16ms target have real headroom well
  // below 0.7x (11.2ms) — the original rule.
  for (let i = 0; i < 119; i++) sample(5);
  assert.equal(state.rungIndex, 0);
  sample(5);
  assert.equal(state.rungIndex, 1, "GPU-headroom rule must still promote exactly as before");
  assert.equal(state.measurement, "gpu-test");
  assert.equal(state.rungPromoteRule, "gpu-headroom", "GPU-measured samples must report the gpu-headroom promote rule");
  assert.equal(mount.getAttribute("data-gosx-scene3d-quality-promote-rule"), "gpu-headroom");
});

test("Scene3D QualityLadder: LayerGroups filter — untagged objects always visible, tagged objects gated by the active rung", () => {
  const { api } = loadSceneAdaptiveQualityAPI();
  const noLadderState = { mode: "tier" };
  assert.equal(api.sceneQualityLadderAdmittedGroups(noLadderState), null, "no ladder governing -> back-compat, no filtering");

  const ladderState = { mode: "ladder", ladder: THREE_RUNG_LADDER.map(function(r, i) {
    return { name: r.name, layerGroups: r.layerGroups || [], postEffects: r.postEffects || [] };
  }), rungIndex: 1 };
  const admitted = api.sceneQualityLadderAdmittedGroups(ladderState);
  assert.deepEqual(admitted, ["particles"]);

  const hero = { id: "hero" }; // untagged
  const farStar = { id: "far-star", qualityGroup: "particles" };
  const decor = { id: "decor", qualityGroup: "far-decor" };
  const objects = [hero, farStar, decor];

  assert.strictEqual(api.sceneFilterObjectsByQualityGroups(objects, null), objects, "no ladder -> same array reference, zero-cost back-compat");

  const filtered = api.sceneFilterObjectsByQualityGroups(objects, admitted);
  assert.deepEqual(filtered, [hero, farStar], "untagged hero always survives; far-decor is not admitted at rung 1");

  const admittedOnly = [hero, farStar];
  const noFilterNeeded = api.sceneFilterObjectsByQualityGroups(admittedOnly, admitted);
  assert.strictEqual(noFilterNeeded, admittedOnly, "nothing dropped -> same array reference, no allocation on the hot per-frame path");
});

test("Scene3D QualityLadder: Points LayerGroups filter — untagged always drawn, tagged gated by rung, name-mapped GLB layers gated via pointQualityGroups", () => {
  const { api } = loadSceneAdaptiveQualityAPI();
  const ladderState = { mode: "ladder", ladder: THREE_RUNG_LADDER.map(function(r, i) {
    return { name: r.name, layerGroups: r.layerGroups || [], postEffects: r.postEffects || [] };
  }), rungIndex: 1 };
  const admitted = api.sceneQualityLadderAdmittedGroups(ladderState);
  assert.deepEqual(admitted, ["particles"]);

  const heroDust = { id: "hero-dust" }; // untagged Points node
  const farDust = { id: "far-dust", qualityGroup: "particles" }; // tagged Points node, admitted
  const decorDust = { id: "decor-dust", qualityGroup: "far-decor" }; // tagged Points node, not admitted at rung 1
  // GLB-extracted point layer: no authored qualityGroup, identified by the
  // SAME `material` field the named-material binding path matches by.
  const nebulaLayer = { id: "nebula-layer-03-points-0", material: "nebula-layer-03" };
  const spareLayer = { id: "spare-layer-points-0", material: "spare-layer" };
  const points = [heroDust, farDust, decorDust, nebulaLayer, spareLayer];
  const pointQualityGroups = new Map([
    ["nebula-layer-03", "particles"], // admitted at rung 1
    ["spare-layer", "far-decor"], // not admitted at rung 1
  ]);

  // No ladder governing -> zero-cost back-compat, same array reference, everything drawn.
  assert.strictEqual(api.sceneFilterPointsByQualityGroups(points, null, pointQualityGroups), points,
    "no ladder -> same array reference, zero-cost back-compat");

  const filtered = api.sceneFilterPointsByQualityGroups(points, admitted, pointQualityGroups);
  assert.deepEqual(Array.from(filtered), [heroDust, farDust, nebulaLayer],
    "untagged points always survive; own qualityGroup gates far-dust/decor-dust; name-mapped nebula layer admitted, spare layer dropped");
  assert.equal(filtered.qualitySkippedCount, 2, "decor-dust and spare-layer were both dropped by the group filter");

  // Own qualityGroup wins over the name-mapped fallback when both are present.
  const overridden = { id: "override", qualityGroup: "particles", material: "spare-layer" };
  assert.equal(api.sceneEffectivePointQualityGroup(overridden, pointQualityGroups), "particles",
    "authored qualityGroup takes precedence over the pointQualityGroups name mapping");

  // Entries with no own tag and no name mapping are untagged (always visible).
  const unmapped = { id: "unmapped", material: "unrelated-layer" };
  assert.equal(api.sceneEffectivePointQualityGroup(unmapped, pointQualityGroups), "");

  const admittedOnly = [heroDust, farDust, nebulaLayer];
  const noFilterNeeded = api.sceneFilterPointsByQualityGroups(admittedOnly, admitted, pointQualityGroups);
  assert.strictEqual(noFilterNeeded, admittedOnly, "nothing dropped -> same array reference, no allocation on the hot per-frame path");
  assert.equal(noFilterNeeded.qualitySkippedCount, 0);
});

test("Scene3D QualityLadder: PointBudgetScale keeps every admitted layer and samples each GLB point array deterministically", () => {
  const { api } = loadSceneAdaptiveQualityAPI();
  const ladderState = { mode: "ladder", ladder: THREE_RUNG_LADDER.map(function(r) {
    return { name: r.name, layerGroups: r.layerGroups || [], postEffects: r.postEffects || [], pointBudgetScale: r.pointBudgetScale || 1 };
  }), rungIndex: 1 };

  assert.equal(api.sceneQualityLadderPointBudgetScale(null), 1);
  assert.equal(api.sceneQualityLadderPointBudgetScale(ladderState), 0.5);

  const core = {
    id: "core-points",
    count: 8,
    positions: new Float32Array([
      0, 0, 0, 1, 0, 0, 2, 0, 0, 3, 0, 0,
      4, 0, 0, 5, 0, 0, 6, 0, 0, 7, 0, 0,
    ]),
    sizes: new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]),
    colors: new Float32Array([
      0, 0, 0, 1, 1, 0, 0, 1, 2, 0, 0, 1, 3, 0, 0, 1,
      4, 0, 0, 1, 5, 0, 0, 1, 6, 0, 0, 1, 7, 0, 0, 1,
    ]),
  };
  const detail = { id: "detail-points", count: 4, positions: new Float32Array(12) };
  const scaled = api.sceneApplyPointBudgetScale([core, detail], 0.5);

  assert.equal(scaled.length, 2, "every admitted layer remains present");
  assert.equal(scaled[0].count, 4);
  assert.equal(scaled[1].count, 2);
  assert.deepEqual(Array.from(scaled[0].positions), [
    1, 0, 0, 3, 0, 0, 5, 0, 0, 7, 0, 0,
  ], "bucket midpoint sampling must preserve spread, not take a prefix");
  assert.deepEqual(Array.from(scaled[0].sizes), [2, 4, 6, 8]);
  assert.equal(scaled.qualityPointBudgetScale, 0.5);
  assert.equal(scaled.qualityPointAuthoredInstances, 12);
  assert.equal(scaled.qualityPointDrawInstances, 6);
  assert.equal(scaled.qualityPointBudgetScaledEntries, 2);
  assert.strictEqual(api.sceneApplyPointBudgetScale([core], 1)[0], core, "scale=1 leaves entries untouched");
  const none = api.sceneApplyPointBudgetScale([core, detail], 1e-30);
  assert.deepEqual([none[0].count, none[1].count, core.count], [0, 0, 8], "a budget of none draws no points");
});

test("Scene3D QualityLadder: PointBudgetScale refreshes mutable typed-array samples", () => {
  const { api } = loadSceneAdaptiveQualityAPI();
  const entry = {
    id: "dynamic-points",
    count: 4,
    positions: new Float32Array([
      0, 0, 0, 1, 0, 0, 2, 0, 0, 3, 0, 0,
    ]),
    sizes: new Float32Array([1, 2, 3, 4]),
    colors: new Float32Array([
      0, 0, 0, 1, 1, 0, 0, 1, 2, 0, 0, 1, 3, 0, 0, 1,
    ]),
  };

  const first = api.sceneApplyPointBudgetScale([entry], 0.5)[0];
  const firstPositions = first.positions;
  assert.deepEqual(Array.from(first.positions), [1, 0, 0, 3, 0, 0]);

  entry.positions[3] = 10;
  entry.positions[9] = 30;
  entry.sizes[1] = 20;
  entry.sizes[3] = 40;
  entry.colors[4] = 10;
  entry.colors[12] = 30;
  const second = api.sceneApplyPointBudgetScale([entry], 0.5)[0];

  assert.strictEqual(second.positions, firstPositions, "stable output buffer may be reused");
  assert.deepEqual(Array.from(second.positions), [10, 0, 0, 30, 0, 0], "same-source mutations must refresh sampled positions");
  assert.deepEqual(Array.from(second.sizes), [20, 40], "same-source mutations must refresh sampled sizes");
  assert.equal(second.colors[0], 10);
  assert.equal(second.colors[4], 30);
});

test("Scene3D QualityLadder: QualityStartRung on a rung with empty/absent LayerGroups admits everything from frame one", () => {
  const { state, api } = createQualityLadderHarness(RAW_TO_GLOW_LADDER, {
    qualityStartRung: 0,
  });
  // No transition (promotion/demotion) has happened yet — this is the raw
  // init-time rung, exactly as QualityStartRung configured it.
  assert.equal(state.rungIndex, 0);
  assert.equal(state.rungReason, "initial");

  const admitted = api.sceneQualityLadderAdmittedGroups(state);
  assert.equal(admitted, null,
    "an active rung with no LayerGroups authored must yield the admit-all sentinel (null), not an empty-but-truthy array");

  const untagged = { id: "hero" };
  const tagged = { id: "far-star", qualityGroup: "particles" };
  const objects = [untagged, tagged];
  assert.deepEqual(api.sceneFilterObjectsByQualityGroups(objects, admitted), objects,
    "both untagged and tagged mesh objects must draw when the active rung has no LayerGroups, from frame one");

  const heroDust = { id: "hero-dust" };
  const farDust = { id: "far-dust", qualityGroup: "particles" };
  const points = [heroDust, farDust];
  const filteredPoints = api.sceneFilterPointsByQualityGroups(points, admitted, new Map());
  assert.deepEqual(Array.from(filteredPoints), [heroDust, farDust],
    "tagged points must also draw when the active rung has no LayerGroups, from frame one");
  assert.equal(filteredPoints.qualitySkippedCount, 0);
});

test("Scene3D QualityLadder: QualityStartRung on a rung WITH explicit LayerGroups still filters correctly from frame one", () => {
  const { state, api } = createQualityLadderHarness(RAW_TO_GLOW_LADDER, {
    qualityStartRung: 1,
  });
  assert.equal(state.rungIndex, 1);
  assert.equal(state.rungReason, "initial");

  const admitted = api.sceneQualityLadderAdmittedGroups(state);
  assert.deepEqual(admitted, ["particles"]);

  const untagged = { id: "hero" };
  const admittedTag = { id: "far-star", qualityGroup: "particles" };
  const rejectedTag = { id: "decor", qualityGroup: "far-decor" };
  const objects = [untagged, admittedTag, rejectedTag];
  assert.deepEqual(api.sceneFilterObjectsByQualityGroups(objects, admitted), [untagged, admittedTag],
    "an explicit-LayerGroups start rung must still gate tagged objects not in the admitted set");

  const heroDust = { id: "hero-dust" };
  const farDust = { id: "far-dust", qualityGroup: "particles" };
  const decorDust = { id: "decor-dust", qualityGroup: "far-decor" };
  const points = [heroDust, farDust, decorDust];
  const filteredPoints = api.sceneFilterPointsByQualityGroups(points, admitted, new Map());
  assert.deepEqual(Array.from(filteredPoints), [heroDust, farDust],
    "an explicit-LayerGroups start rung must still gate tagged points not in the admitted set");
  assert.equal(filteredPoints.qualitySkippedCount, 1);
});

// --- adaptiveQuality+QualityLadder warning fix ---
test("Scene3D adaptiveQuality+QualityLadder warning fires only for explicit tier config, silent on plain framework defaults", async () => {
  async function mountWithProps(id, sceneProps, extraProps) {
    const mount = new FakeElement("div", null);
    mount.id = id;
    const env = createContext({
      elements: [mount],
      enableWebGL: true,
      disableCanvas2D: true,
      manifest: {
        engines: [
          {
            id: "engine-" + id,
            component: "GoSXScene3D",
            kind: "surface",
            mountId: id,
            jsExport: "GoSXScene3D",
            props: Object.assign({ width: 320, height: 240, autoRotate: false, scene: sceneProps }, extraProps || {}),
            capabilities: ["canvas", "webgl", "animation"],
          },
        ],
      },
    });
    const warnLog = [];
    const origWarn = env.context.console.warn;
    env.context.console.warn = function() {
      warnLog.push(Array.from(arguments).join(" "));
      if (typeof origWarn === "function") origWarn.apply(env.context.console, arguments);
    };
    runScript(bootstrapSource, env.context, "bootstrap.js");
    await flushAsyncWork();
    return { env, mount, warnLog };
  }

  function ladderWarnings(warnLog) {
    return warnLog.filter(function(w) { return w.indexOf("QualityLadder overrides adaptiveQuality") !== -1; });
  }

  const ladder = [{ name: "raw" }, { name: "glow", postEffects: ["bloom"] }];

  // Plain adaptiveQuality:true is every scene's framework-default opt-in
  // (built-in full/balanced/survival presets, no author-configured tier
  // substance) — authoring it alongside a ladder must stay silent.
  const plain = await mountWithProps("scene-ladder-warn-plain", { qualityLadder: ladder }, { adaptiveQuality: true });
  assert.equal(ladderWarnings(plain.warnLog).length, 0,
    "plain adaptiveQuality:true (framework defaults) + ladder must NOT warn");

  // An explicitly requested tier is real authored substance the ladder
  // strands — this must warn.
  const explicitTier = await mountWithProps("scene-ladder-warn-tier", { qualityLadder: ladder }, { adaptiveQuality: true, adaptiveQualityTier: "balanced" });
  assert.equal(ladderWarnings(explicitTier.warnLog).length, 1,
    "explicit adaptiveQualityTier alongside a ladder must warn exactly once");

  // An explicit profile override is likewise real authored substance.
  const explicitProfiles = await mountWithProps("scene-ladder-warn-profiles", { qualityLadder: ladder }, {
    adaptiveQuality: true,
    qualityProfiles: { full: { dprCap: 2 } },
  });
  assert.equal(ladderWarnings(explicitProfiles.warnLog).length, 1,
    "explicit qualityProfiles override alongside a ladder must warn exactly once");

  // No adaptiveQuality authored at all + a ladder must also stay silent
  // (back-compat: nothing to strand).
  const noAdaptive = await mountWithProps("scene-ladder-warn-none", { qualityLadder: ladder }, {});
  assert.equal(ladderWarnings(noAdaptive.warnLog).length, 0,
    "no adaptiveQuality authored + ladder must NOT warn");
});

test("Scene3D publishes the renderer's image-lighting result for page checks", () => {
  const h = createAdaptiveQualityHarness({ qualityTier: "full" });
  let ibl = { requested: true, active: false, state: "loading", reason: "product-pending", radianceMipLevels: 0 };
  h.renderer.iblStatus = () => ibl;
  for (let i = 0; i < 31; i++) h.sample(5);
  assert.equal(h.mount.getAttribute("data-gosx-scene3d-ibl-state"), "loading");
  assert.equal(h.mount.getAttribute("data-gosx-scene3d-ibl-reason"), "product-pending");
  assert.equal(h.mount.getAttribute("data-gosx-scene3d-ibl-radiance-mips"), "0");
  ibl = { requested: true, active: true, state: "active", reason: "", radianceMipLevels: 7 };
  for (let i = 0; i < 31; i++) h.sample(5);
  assert.equal(h.mount.getAttribute("data-gosx-scene3d-ibl-state"), "active");
  assert.ok(!h.mount.getAttribute("data-gosx-scene3d-ibl-reason"), "no reason once active");
  assert.equal(h.mount.getAttribute("data-gosx-scene3d-ibl-radiance-mips"), "7");
  // A failure names its reason and binds no mips.
  h.renderer.iblStatus = () => ({ state: "failed", reason: "product-upload", active: false });
  for (let i = 0; i < 31; i++) h.sample(5);
  assert.equal(h.mount.getAttribute("data-gosx-scene3d-ibl-state"), "failed");
  assert.equal(h.mount.getAttribute("data-gosx-scene3d-ibl-reason"), "product-upload");
});

test("Scene3D governor settings and rung budgets reach the quality state", () => {
  const { api } = loadSceneAdaptiveQualityAPI();
  const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
    [{}, { targetFrameMS: 16.7, cooldownMS: 1500, severeCooldownMS: 750, badFramesNeeded: 20, severeFramesNeeded: 3, tierPromoteFrames: 300, rungPromoteFrames: 120, rungPromoteThreshold: 0.7 }],
    [{ autoQualityGovernor: { targetFrameMS: 100, severeFrameMS: 200, cooldownMS: 8000, severeCooldownMS: 60, badFrames: 7, severeFrames: 2, promoteFrames: 40, promoteThreshold: 0.5 } },
      { targetFrameMS: 100, severeFrameMS: 200, cooldownMS: 8000, severeCooldownMS: 60, badFramesNeeded: 7, severeFramesNeeded: 2, tierPromoteFrames: 40, rungPromoteFrames: 40, promoteThreshold: 0.5, rungPromoteThreshold: 0.5 }],
    [{ adaptiveTargetFrameMS: 4, adaptiveCooldownMS: 100, adaptiveSevereCooldownMS: 5000 }, { targetFrameMS: 4, cooldownMS: 100, severeCooldownMS: 100 }],
  ];
  for (const [props, want] of cases) {
    const state = api.createSceneAdaptiveQualityState(props, {}, { tier: "full" });
    for (const key of Object.keys(want)) assert.equal(state[key], want[key], `${key} for ${JSON.stringify(props)}`);
  }
  const { ladder } = api.createSceneAdaptiveQualityState({ qualityLadder: [
    { computeBudgetScale: 1e-30, pointBudgetScale: 1e-30, auxiliaryScale: 0.5, msaaSampleCap: 2, selectiveSpecular: false }, {},
  ] }, {}, { tier: "full" });
  assert.deepEqual([ladder[0].computeBudgetScale, ladder[0].pointBudgetScale, ladder[0].auxiliaryScale, ladder[0].msaaSampleCap, ladder[0].selectiveSpecular], [1e-30, 1e-30, 0.5, 2, false]);
  assert.deepEqual([ladder[1].computeBudgetScale, ladder[1].pointBudgetScale, ladder[1].auxiliaryScale, ladder[1].msaaSampleCap], [1, 1, 1, undefined]);
});

// Loads one top-level function of a runtime source into its own realm.
function runtimeFunctions(text: string, names: string[], scope: Record<string, any>) {
  const fs = require("node:fs"), ts = require("../runtime/node_modules/typescript");
  const source = ts.transpileModule(/\.ts$/.test(text) ? fs.readFileSync(path.join(__dirname, "..", text), "utf8") : text, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const context = vm.createContext(scope);
  for (const name of names) {
    const match = new RegExp(`\\n([ \\t]*)function ${name}\\([\\s\\S]*?\\n\\1\\}`).exec(source);
    assert.ok(match, name);
    vm.runInContext(match![0], context);
  }
  return context as any;
}

test("Scene3D quality, environment and curve settings act where they are read", () => {
  const webgl = runtimeFunctions(require("./scene3d-renderer-source-set.ts").readSceneRendererBackendSrc("webgl"), ["sceneWebGLShadowHeld", "sceneWebGLPostSamples", "sceneWebGLSpecularUnsupported"], { Event, scenePBRPostSamples: new Map([["gl", 4]]) });
  for (const [cadence, want] of [[0, 8], [1, 8], [3, 3], [100, 1]]) {
    const slot = {};
    let drawn = 0;
    for (let frame = 0; frame < 8; frame++) if (!webgl.sceneWebGLShadowHeld(slot, cadence, {})) drawn++;
    assert.equal(drawn, want, `shadow redraws in 8 frames at cadence ${cadence}`);
  }
  // A still scene must be asked to draw on until the kept map is due; a moving one draws anyway.
  for (const [wants, want] of [["false", 2], ["true", 0]] as const) {
    let asked = 0;
    const slot = {}, canvas = { parentNode: { getAttribute: () => wants }, dispatchEvent: () => asked++ };
    for (let frame = 0; frame < 3; frame++) webgl.sceneWebGLShadowHeld(slot, 8, canvas);
    assert.equal(asked, want, `frames asked for with wants-animation ${wants}`);
  }
  for (const [args, want] of [[[null, false, {}], 4], [[[1], false, {}], 1], [[null, true, {}], 1], [[null, false, { postFXSuppressed: true }], 1]] as const) {
    assert.equal(webgl.sceneWebGLPostSamples("gl", ...args), want, JSON.stringify(args));
  }
  const gl = { getExtension: () => ({}) };
  assert.equal(webgl.sceneWebGLSpecularUnsupported(gl, {}), false);
  assert.equal(webgl.sceneWebGLSpecularUnsupported(gl, { qualityOptions: { selectiveSpecular: false } }), true);

  const core = runtimeFunctions("js/bootstrap-src/10-runtime-scene-core.ts", ["sceneEnvironmentPostEffects"], { sceneNumber: (v: unknown, f: number) => Number.isFinite(Number(v)) && v != null ? Number(v) : f });
  const passes = (effects: any[], environment: any, heldBack = false) => JSON.parse(JSON.stringify(core.sceneEnvironmentPostEffects(effects, environment, heldBack)));
  const lowered = { kind: "toneMapping", mode: "aces", exposure: 1, environment: true };
  assert.deepEqual(passes([lowered], { toneMapping: "reinhard", exposure: 2 }), [{ ...lowered, mode: "reinhard", exposure: 2 }]);
  assert.deepEqual(passes([{ kind: "toneMapping", mode: "aces" }], { toneMapping: "reinhard" }), [{ kind: "toneMapping", mode: "aces" }], "an authored pass keeps its values");
  assert.deepEqual(passes([], { toneMapping: "agx" }), [{ kind: "toneMapping", mode: "agx", exposure: 1 }]);
  assert.deepEqual(passes([], { toneMapping: "aces" }), []);
  assert.deepEqual(passes([], { toneMapping: "gt" }, true), [], "a held-back chain stays empty");

  const warnings: string[] = [];
  const optics = runtimeFunctions("runtime/scene3d/optics-tonemap-bridge.ts", ["reportUnknownOpticsCurve"], { unknownOpticsCurves: new Set(), console: { warn: (m: string) => warnings.push(m) } });
  for (const name of ["agx", "PBR_Neutral", "", "vivid", "vivid"]) optics.reportUnknownOpticsCurve(name);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /vivid/);
});

test("Scene3D live governor settings and the compute budget of a graph apply to what is running", () => {
  const quality = runtimeFunctions("runtime/scene3d/mount-quality.ts", ["sceneApplyGovernorSettings"], { sceneNumber: (v: unknown, f: number) => Number.isFinite(Number(v)) && v != null ? Number(v) : f });
  const state: Record<string, number> = {};
  quality.sceneApplyGovernorSettings(state, {});
  quality.sceneApplyGovernorSettings(state, { adaptiveCooldownMS: 8000, autoQualityGovernor: { badFrames: 4 } });
  assert.deepEqual([state.cooldownMS, state.severeCooldownMS, state.badFramesNeeded], [8000, 750, 4]);
  for (const [props, want] of [[{ autoQualityGovernor: { targetFrameMS: 100 } }, 100], [{ adaptiveTargetFrameMS: 25 }, 25], [{}, 16.7]] as const) {
    quality.sceneApplyGovernorSettings(state, props);
    assert.deepEqual([state.targetFrameMS, state.cpuRAFBudgetMS], [want, Math.max(want, 1000 / 60)], `live target of ${JSON.stringify(props)}`);
  }

  let runs = 0;
  const set: number[] = [];
  const runner = { hasParam: (k: string) => k === "computeBudgetScale", setValue: (_k: string, v: number) => set.push(v), run: () => { runs++; }, exports: () => ({ a: 1 }) };
  const elio = runtimeFunctions("runtime/scene3d/elio-graph.ts", ["syncSceneGraphs"], { create: () => runner });
  const owner = {}, graphs = [{ id: "sim", module: {} }];
  for (const budget of [undefined, 0.5, 1e-30]) assert.ok(elio.syncSceneGraphs(owner, graphs, "webgl2", {}, { computeBudgetScale: budget }).sim);
  assert.deepEqual(set, [1, 0.5, 1e-30]);
  assert.equal(runs, 2, "a budget of none runs no graph and keeps its exports");
});
