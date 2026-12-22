// Module bridge installed by bootstrap-feature-scene3d-selena-effect.js.
import {
  createDefaultFlagshipConfig,
  buildFlagshipFrameGraph,
  runAliasedFlagshipFrame,
  disposeFlagshipFrameGraph,
} from "./flagship-pipeline.mts";

type FlagshipFrameGraphAPI = {
  createDefaultFlagshipConfig: typeof createDefaultFlagshipConfig;
  buildFlagshipFrameGraph: typeof buildFlagshipFrameGraph;
  runAliasedFrame: typeof runAliasedFrame;
  disposeFlagshipFrameGraph: typeof disposeFlagshipFrameGraph;
};

function runAliasedFrame(ctx: any): any {
  const execution = runAliasedFlagshipFrame(ctx);
  // The graph above only plans. The Selena post chain is what it places for
  // real (selena-effect-wgpu.mts), so report what that chain allocated.
  const chain = window.__gosx_scene3d_selena_effect_api?.selenaPostChainStats?.(ctx.owner);
  if (chain && execution?.telemetry) {
    Object.assign(execution.telemetry, { selenaPostChain: chain });
  }
  return execution;
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_frame_graph_api = {
    createDefaultFlagshipConfig,
    buildFlagshipFrameGraph,
    runAliasedFrame,
    disposeFlagshipFrameGraph,
  } satisfies FlagshipFrameGraphAPI;
}
