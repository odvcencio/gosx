import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFlagshipFrameGraph,
  createDefaultFlagshipConfig,
  disposeFlagshipFrameGraph,
  runAliasedFlagshipFrame,
  type FlagshipFramePlan,
  type FlagshipPassContext,
} from "../runtime/scene3d/flagship-pipeline.mts";

const fullPassOrder: readonly string[] = [
  "StudioIBL",
  "VSMShadow",
  "VisBuffer",
  "PlanarReflector",
  "GTAO",
  "SSR",
  "RadianceCascades",
  "OpticsAgXEDR",
  "SelenaPostChain",
  "Present",
];

test("full flagship HDR frame graph has deterministic ordering and useful alias savings", () => {
  const config = createDefaultFlagshipConfig(1920, 1080);
  const plan = buildFlagshipFrameGraph(config);

  assert.deepEqual(plan.orderedPasses, fullPassOrder);
  assert.deepEqual(plan.activePasses.map((pass) => pass.name), fullPassOrder);
  assert.deepEqual(plan.culledPasses, []);
  assert.ok(plan.aliasedSavingsRatio >= 0.3, `expected >= 30% savings, got ${plan.aliasedSavingsRatio}`);
  assert.equal(plan.resourceBytes.byResource["scene-depth"], 1920 * 1080 * 4);
  assert.ok(plan.resourceBytes.byResource["ibl-cubemap"] > 0);
  assert.ok(plan.resourceBytes.byResource["ibl-prefiltered"] > 0);
  assert.ok(plan.resourceBytes.byResource["vsm-page-pool"] >= 4 * 1024 * 1024);
  assert.equal(plan.signature, buildFlagshipFrameGraph(config).signature);
});

test("disabled optional passes are genuinely culled and the remaining path stays ordered", () => {
  const config = {
    ...createDefaultFlagshipConfig(1280, 720),
    enableGTAO: false,
    enableSSR: false,
    enableRadianceCascades: false,
  };
  const plan = buildFlagshipFrameGraph(config);

  assert.ok(plan.culledPasses.includes("GTAO"));
  assert.ok(plan.culledPasses.includes("SSR"));
  assert.ok(plan.culledPasses.includes("RadianceCascades"));
  assert.ok(!plan.orderedPasses.includes("GTAO"));
  assert.ok(!plan.orderedPasses.includes("SSR"));
  assert.ok(!plan.orderedPasses.includes("RadianceCascades"));
  assert.deepEqual(plan.orderedPasses, [
    "StudioIBL",
    "VSMShadow",
    "VisBuffer",
    "PlanarReflector",
    "OpticsAgXEDR",
    "SelenaPostChain",
    "Present",
  ]);
  assert.ok(plan.orderedPasses.indexOf("PlanarReflector") < plan.orderedPasses.indexOf("OpticsAgXEDR"));
  assert.equal(plan.frameGraphPlan.passes.at(-1)?.name, "Present");
});

test("live frame execution caches plans, invokes hooks, records telemetry, and disposes", () => {
  interface TestOwner {
    _gosxFlagshipFrameGraphPlans?: Map<string, FlagshipFramePlan>;
    _gosxFrameGraphTelemetry?: Record<string, unknown>;
  }
  const owner: TestOwner = {};
  const frame: { frameGraph?: Record<string, unknown> } = {};
  const calls: string[] = [];
  const passHandler = (context: FlagshipPassContext): string => {
    calls.push(context.pass.name);
    return `${context.pass.name}:${context.passIndex}`;
  };
  const ctx = {
    owner,
    device: {},
    encoder: {},
    environment: {},
    frame,
    width: 640,
    height: 360,
    colorView: {},
    passHandlers: { GTAO: passHandler },
  };

  const first = runAliasedFlagshipFrame(ctx);
  const second = runAliasedFlagshipFrame(ctx);
  assert.equal(first.plan, second.plan);
  assert.equal(first.signature, second.signature);
  assert.deepEqual(calls, ["GTAO", "GTAO"]);
  assert.equal(first.passResults.GTAO, "GTAO:4");
  assert.deepEqual(first.passTelemetry[4], {
    passName: "GTAO",
    passIndex: 4,
    handlerInvoked: true,
    result: "GTAO:4",
  });
  assert.deepEqual(first.executedPasses, fullPassOrder);
  assert.equal(owner._gosxFrameGraphTelemetry, second.telemetry);
  assert.equal(frame.frameGraph, second.telemetry);
  assert.equal((first.telemetry as { passCount: number }).passCount, fullPassOrder.length);

  const alternate = runAliasedFlagshipFrame({
    ...ctx,
    environment: { flagshipPipeline: { enableSSR: false } },
  });
  assert.notEqual(alternate.plan, first.plan);
  assert.equal(owner._gosxFlagshipFrameGraphPlans?.size, 2);
  disposeFlagshipFrameGraph(owner);
  assert.equal(owner._gosxFlagshipFrameGraphPlans, undefined);
  assert.equal(owner._gosxFrameGraphTelemetry, undefined);
  assert.equal(frame.frameGraph, undefined);

  const afterDispose = runAliasedFlagshipFrame(ctx);
  assert.notEqual(afterDispose.plan, first.plan);
  disposeFlagshipFrameGraph(owner);
});

test("invalid flagship dimensions fail with RangeError", () => {
  assert.throws(() => createDefaultFlagshipConfig(0, 1080), RangeError);
  assert.throws(() => buildFlagshipFrameGraph({
    ...createDefaultFlagshipConfig(1, 1),
    width: Number.POSITIVE_INFINITY,
  }), RangeError);
  assert.throws(() => createDefaultFlagshipConfig(1.5, 10), RangeError);
});
